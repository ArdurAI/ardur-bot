import { SERVER_REFUSAL, SETTINGS_UNREADABLE } from "@ardurbot/contracts/desktop-errors";
import { desktopBridge } from "../../lib/desktop";
import { actionMessage, errorMessage } from "../../lib/orpc-action-message";

function desktopError(message: string): { name?: string; raised?: string } {
  const [, name, raised] =
    message.match(/^Error invoking remote method 'desktop\.[^']+': (\w+): (.*)$/s) ?? [];
  return { name, raised };
}

/** The settings of the extensions cannot be opened on this computer, such as after a move. */
export function settingsUnreadable(error: unknown): boolean {
  return desktopError(errorMessage(error, "")).name === SETTINGS_UNREADABLE;
}

/**
 * Why a call on these pages failed, or "" when nobody wrote a reason for people. The server's own
 * reason is taken as it is, also when the desktop app passes it on. The app's own reasons are plain
 * errors with one sentence. Electron puts the call's name in front of it, and what the system or a
 * library says ("ENOENT: …, open '/…'") is no such sentence.
 */
export function customizationReason(error: unknown): string {
  const fromServer = actionMessage(error, "");
  if (fromServer) return fromServer;
  const message = errorMessage(error, "");
  const { name, raised } = desktopError(message);
  if (name === SERVER_REFUSAL || name === SETTINGS_UNREADABLE) return raised ?? "";
  const text = name === "Error" ? (raised ?? "") : message;
  return /^[A-Z][a-z ][^\n]*\.$/.test(text) && !text.startsWith("Error ") ? text : "";
}

export async function ensureCustomizationHost() {
  const desktop = desktopBridge();
  if (!desktop?.customization) throw new Error("Open the desktop app to manage local servers.");
  if ((await desktop.customization.info()).packaged) {
    if (!desktop.host) throw new Error("Connect this computer first.");
    const host = await desktop.host.state();
    // The app's own services already run on this computer. Only another server needs a pairing.
    if (!host.configured && !host.local) await desktop.host.setup();
  }
  return desktop.customization;
}
