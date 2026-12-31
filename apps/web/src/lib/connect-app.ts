import { abortableDelay } from "@ardurbot/core";
import { desktopBridge } from "./desktop";
import { rpc } from "./rpc";

const POPUP = "ardurbot-app-connect";
const POPUP_FEATURES = "popup,width=560,height=720";

/**
 * Connects an app through its provider's sign-in page and waits up to two minutes for it.
 * Aborting `signal` stops the waiting only: a sign-in that is under way can still finish.
 */
export async function connectApp(
  app: { connectorId: string; provider: string; displayName: string },
  signal: AbortSignal,
): Promise<"connected" | "waiting"> {
  // A browser allows a new window only right after the click, so it opens before the server is
  // asked. The desktop app allows it any time, and only for the real address.
  const popup = desktopBridge() ? null : window.open("about:blank", POPUP, POPUP_FEATURES);
  try {
    const started = await rpc.connections.begin(app);
    if (!started.authorizationUrl || signal.aborted) popup?.close();
    else if (popup) popup.location.href = started.authorizationUrl;
    else window.open(started.authorizationUrl, POPUP, POPUP_FEATURES);
    for (let i = 0; i < 60 && !signal.aborted; i += 1) {
      const row = await rpc.connections
        .complete({ connectionId: started.connectionId })
        .catch(() => undefined);
      if (row?.status === "connected") return "connected";
      await abortableDelay(2_000, signal);
    }
    return "waiting";
  } catch (error) {
    popup?.close();
    throw error;
  }
}
