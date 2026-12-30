import { desktopBridge } from "../../lib/desktop";
import { actionMessage, errorMessage } from "../../lib/orpc-action-message";

/**
 * Why a call on these pages failed, or "" when nobody wrote a reason for people. The server's own
 * reason is taken as it is. The desktop app raises its reasons as a plain error with one sentence. Electron puts the call's name in front of
 * it, and what the system or a library says ("ENOENT: …, open '/…'") is no such sentence.
 */
export function customizationReason(error: unknown): string {
  const fromServer = actionMessage(error, "");
  if (fromServer) return fromServer;
  const text = errorMessage(error, "").replace(
    /^Error invoking remote method 'desktop\.[^']+': Error: /,
    "",
  );
  return /^[A-Z][a-z ][^\n]*\.$/.test(text) && !text.startsWith("Error ") ? text : "";
}

export async function ensureCustomizationHost() {
  const desktop = desktopBridge();
  if (!desktop?.customization) throw new Error("Open the desktop app to manage local servers.");
  if ((await desktop.customization.info()).packaged && !(await desktop.host?.state())?.configured) {
    if (!desktop.host) throw new Error("Connect this computer first.");
    await desktop.host.setup();
  }
  return desktop.customization;
}
