import { request } from "node:https";
import type { TLSSocket } from "node:tls";
import { canonicalDispatchJson } from "@ardurbot/contracts";
import { certificateMatches } from "./crypto.js";

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 | 3 = 1,
    /** The home's answer, when it refused a request. */
    readonly status?: number,
  ) {
    super(message);
  }
}
/** How the home's sentence starts, and what we say for it. */
const REFUSALS = [
  ["This device is unavailable", "This device is unavailable; pair it again at home."],
  ["This device is no longer", "This device is unavailable; pair it again at home."],
  ["This device is not allowed", "This device may not do this; check its permissions at home."],
  [
    "Ask the owner to approve this device",
    "The owner must approve this device first, in Settings, Account.",
  ],
  ["This record is unavailable", "Not found, or not sent from this device."],
  ["This task is unavailable", "Task not found, or this device may not stop it."],
  ["This bot is unavailable", "This bot is unavailable; choose one from ardur bots."],
  // The home picks a bot when none is named, so this means that it has none.
  ["Choose a bot", "There is no bot at home yet; create one there first."],
  ["Dispatch is off", "Sending tasks is switched off at home, in Settings, System, Dispatch."],
] as const;
/** Our own sentence for a refusal: text from the home is never shown. */
function refusal(path: string, status: number, message: unknown): string {
  const known =
    typeof message === "string" && REFUSALS.find(([start]) => message.startsWith(start));
  if (known) return known[1];
  if (status === 401 || status === 403)
    return path === "/device/pair"
      ? "This pairing code has expired or was used before. Copy a new one from Settings, Devices."
      : "This action is unavailable from this device.";
  if (status === 429) return "Home is busy; wait a moment, then try again.";
  return "Home could not finish this request; try again.";
}
export const HOME_CHANGED = "This home's identity changed; pair this device again.";
export const HOME_UNREACHABLE = "Home unreachable — check that Ardur is running";
export type Transport = (
  url: string,
  fingerprint: string,
  body: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;
export const pinnedPost: Transport = (url, fingerprint, body, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CliError("Waiting stopped."));
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      target.username ||
      target.password ||
      target.search ||
      target.hash
    )
      return reject(new CliError("Choose an HTTPS home.", 3));
    const encoded = canonicalDispatchJson(body);
    // Home uses a self-signed certificate. Its exact out-of-band pin, validity
    // and later signed nonce proof replace public-CA trust, never an insecure mode.
    const req = request(
      target,
      {
        method: "POST",
        agent: false,
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(encoded),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) req.destroy(new CliError("Home returned too much data."));
          else chunks.push(chunk);
        });
        res.on("error", () => reject(new CliError(HOME_UNREACHABLE)));
        res.on("end", () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const status = res.statusCode ?? 500;
            if (status < 200 || status >= 300) {
              // Do not echo arbitrary remote error data or redirects.
              const message = refusal(target.pathname, status, result.message);
              return reject(
                new CliError(message, status === 401 || status === 403 ? 2 : 1, status),
              );
            }
            resolve(result);
          } catch {
            reject(new CliError(HOME_UNREACHABLE));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new CliError(HOME_UNREACHABLE)), 15_000);
    const abort = () => req.destroy(new CliError("Waiting stopped."));
    signal?.addEventListener("abort", abort, { once: true });
    req.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
    req.once("error", (error) =>
      reject(error instanceof CliError ? error : new CliError(HOME_UNREACHABLE)),
    );
    req.once("socket", (socket) => {
      const tls = socket as TLSSocket;
      tls.once("secureConnect", () => {
        if (signal?.aborted || req.destroyed) return;
        const cert = tls.getPeerCertificate();
        if (!cert.raw || !certificateMatches(cert.raw, fingerprint)) {
          req.destroy(new CliError(HOME_CHANGED, 2));
          return;
        }
        // No HTTP headers or request body leave before the certificate is checked.
        req.end(encoded);
      });
    });
  });
