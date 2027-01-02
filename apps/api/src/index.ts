import type { Socket } from "node:net";
import { loadRootEnv } from "@ardurbot/core/node/load-root-env";

loadRootEnv();

import { SERVICE_NAMES } from "@ardurbot/logging";
import { createRootLogger } from "@ardurbot/logging/axiom";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadAppEnv } from "./app-env.js";
import { answerPasswordReset } from "./owner-password-reset.js";

const logger = createRootLogger(SERVICE_NAMES.api);

try {
  const env = loadAppEnv();
  const { app, stop, installTerminal, passwordReset, startDeviceListener } = await createApp({
    ...env,
    logger,
  });
  const server = serve({ fetch: app.fetch, port: env.port, hostname: env.apiHost });
  // Long-lived connections (threads.subscribe SSE streams) never end on their
  // own, so server.close() alone waits forever for them. Track sockets and
  // force-close any still open after a short grace period for in-flight
  // requests, or every restart/shutdown hangs until something force-kills it.
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    await startDeviceListener();
    logger.info("api listening", { "http.host": env.apiHost, "http.port": env.port });
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stop();
    throw error;
  }

  installTerminal(server);
  answerPasswordReset(process, passwordReset);

  const shutdown = async () => {
    await stop();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const grace = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 2_000);
    await closed;
    clearTimeout(grace);
    await logger.flush({ timeoutMs: 2_000 });
  };
  // One stop and one report of its failure, however often it is asked for: when nobody reads the
  // output any more, each failed log line asks again.
  let stopping = false;
  const stopAndExit = () => {
    if (stopping) return;
    stopping = true;
    void shutdown().then(
      // A call this process made can stay open for longer than anybody waits: the updater answers
      // only after it has replaced this very server.
      () => process.exit(0),
      async (error) => {
        logger.error("api did not stop cleanly", error);
        await logger.flush({ timeoutMs: 2_000 });
        process.exit(1);
      },
    );
  };
  // Not `once`: without a listener, a second signal would end the process in the middle of this.
  process.on("SIGTERM", stopAndExit);
  process.on("SIGINT", stopAndExit);
  // The desktop app that started this process is gone: it must not keep the port. Its output has
  // no reader any more either, and a failed log line must not cut the stop short.
  process.on("disconnect", stopAndExit);
  if (process.connected === false) stopAndExit();
  for (const output of [process.stdout, process.stderr]) output.on("error", stopAndExit);
} catch (error) {
  logger.error("api startup failed", error);
  await logger.flush({ timeoutMs: 2_000 });
  process.exit(1);
}
