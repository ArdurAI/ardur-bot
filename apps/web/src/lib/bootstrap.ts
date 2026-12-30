import type { AppBootstrap } from "@ardurbot/contracts";
import { initialBootstrapTarget } from "./bootstrap-target";
import { markOnce } from "./performance";
import { clearSpaceSelection, rpc, selectedSpaceId } from "./rpc";

let primedBootstrap: { botId?: string; promise: Promise<AppBootstrap> } | null = null;

const initialTarget = initialBootstrapTarget(
  window.location.pathname,
  Boolean(window.ardurbotDesktop),
);
if (initialTarget) {
  const { botId } = initialTarget;
  const promise = requestBootstrap(botId);
  // Authentication can redirect before Shell consumes this speculative request.
  // Register a rejection handler immediately while preserving rejection for a consumer.
  void promise.catch(() => undefined);
  primedBootstrap = { botId, promise };
}

export function takeInitialBootstrap(botId?: string) {
  const primed = primedBootstrap;
  primedBootstrap = null;
  if (primed && primed.botId === botId) return primed.promise;
  return requestBootstrap(botId);
}

function requestBootstrap(botId?: string) {
  markOnce("rk:renderer:bootstrap-request-start");
  return rpc.bootstrap(botId ? { botId } : {}).then(
    (bootstrap) => {
      markOnce("rk:renderer:bootstrap-response");
      return bootstrap;
    },
    async (error) => {
      await forgetDeletedSpace();
      throw error;
    },
  );
}

/**
 * The space chosen in this browser can be deleted on another device. The server then refuses every
 * request for it, so start again without it. Nothing is unsent yet when the app starts.
 */
async function forgetDeletedSpace() {
  const chosen = selectedSpaceId();
  if (!chosen) return;
  const list = await rpc.spaces.list({}, { context: { spaceId: null } }).catch(() => null);
  if (!list || list.spaces.some((space) => space.id === chosen)) return;
  if (selectedSpaceId() !== chosen) return;
  clearSpaceSelection();
  if (!selectedSpaceId()) window.location.replace("/app");
}
