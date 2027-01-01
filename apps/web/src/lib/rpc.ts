import type { AppContract } from "@ardurbot/contracts";
import { LOCAL_SETTINGS_PAGE, LOCAL_SETTINGS_RPC } from "@ardurbot/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import { desktopBridge } from "./desktop";
import { liveRequest } from "./live-request";
import type {} from "./scoreboard-trace";
import { noteServer } from "./server-reach";

const SPACE_STORAGE_KEY = "ardurbot:space-id";

type RpcClientContext = { spaceId?: string | null };

export function selectedSpaceId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(SPACE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function selectSpace(id: string): boolean {
  try {
    window.localStorage.setItem(SPACE_STORAGE_KEY, id);
    return true;
  } catch {
    try {
      // Write failed but the desired selection is already durable — treat as success.
      return window.localStorage.getItem(SPACE_STORAGE_KEY) === id;
    } catch {
      return false;
    }
  }
}

export function clearSpaceSelection(): void {
  try {
    window.localStorage.removeItem(SPACE_STORAGE_KEY);
  } catch {
    // Ignore storage failures on sign-out / reset paths.
  }
}

/** Adds `x-ardurbot-space-id` when a space is selected. */
export function withSpaceHeaders(
  init?: HeadersInit,
  spaceId: string | null = selectedSpaceId(),
): Headers {
  const headers = new Headers(init);
  if (spaceId) headers.set("x-ardurbot-space-id", spaceId);
  else headers.delete("x-ardurbot-space-id");
  return headers;
}

const unauthorizedListeners = new Set<() => void>();
/** The server did not accept the sign-in of a request, for example after "sign out everywhere". */
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

const link = new RPCLink<RpcClientContext>({
  interceptors: [
    ({ path, next }) => {
      if (!globalThis.__ardurTrace) return next();
      const submittedAt = performance.now();
      return import("./scoreboard-trace").then(
        ({ traceRpc }) => traceRpc(path, next, submittedAt),
        () => next(),
      );
    },
  ],
  url: () =>
    typeof window === "undefined"
      ? "http://127.0.0.1:5173/rpc"
      : `${window.location.origin}${window.location.pathname === LOCAL_SETTINGS_PAGE ? LOCAL_SETTINGS_RPC : "/rpc"}`,
  fetch: async (input, init, options, path) => {
    const request = new Request(input, init);
    if (typeof window !== "undefined" && window.location.pathname === LOCAL_SETTINGS_PAGE) {
      const bridge = desktopBridge()?.localSettings;
      if (!bridge) throw new Error("Local settings require the desktop app");
      const result = await bridge.request(new URL(request.url).pathname, await request.text());
      return new Response(result.body, {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    }
    const spaceId =
      options.context.spaceId === undefined ? selectedSpaceId() : options.context.spaceId;
    try {
      const send = path.at(-1) === "subscribe" ? liveRequest : fetch;
      const response = await send(request, {
        headers: withSpaceHeaders(request.headers, spaceId),
        credentials: "include",
      });
      noteServer(response.status < 502);
      if (response.status === 401) for (const listener of unauthorizedListeners) listener();
      return response;
    } catch (error) {
      if (!request.signal.aborted) noteServer(false);
      throw error;
    }
  },
});

export const rpc: ContractRouterClient<AppContract, RpcClientContext> = createORPCClient(link);
