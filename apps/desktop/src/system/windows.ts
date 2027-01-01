import type { Session } from "electron";
import { BrowserWindow, screen, shell } from "electron";
import { desktopAccessibilityWebPreferences } from "../accessibility.js";
import { safeExternalUrl } from "../setup-config.js";

const QUICK_ACCESS = { width: 560, height: 240 };

export function createQuickAccessWindow(input: {
  rendererUrl: string;
  targetUrl: string;
  session: Session;
  preload?: string;
}) {
  const url = new URL(input.rendererUrl);
  if (url.origin !== new URL(input.targetUrl).origin || !safeExternalUrl(url.href))
    throw new Error("Open your home before using quick access.");
  const window = new BrowserWindow({
    ...QUICK_ACCESS,
    minWidth: 400,
    minHeight: 180,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    show: false,
    title: "Quick access",
    webPreferences: {
      session: input.session,
      ...(input.preload ? { preload: input.preload } : {}),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      ...desktopAccessibilityWebPreferences(),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== url.origin) event.preventDefault();
  });
  window.webContents.on("before-input-event", (event, key) => {
    if (key.type === "keyDown" && key.key === "Escape") {
      event.preventDefault();
      window.close();
    }
  });
  window.once("ready-to-show", () => {
    // The page has the text size of the main window, so the window needs the same factor.
    const zoom = window.webContents.getZoomFactor();
    if (zoom > 1) {
      const { workArea } = screen.getDisplayMatching(window.getBounds());
      window.setSize(
        Math.min(workArea.width, Math.round(QUICK_ACCESS.width * zoom)),
        Math.min(workArea.height, Math.round(QUICK_ACCESS.height * zoom)),
      );
      window.center();
    }
    window.show();
    window.focus();
  });
  void window.loadURL(url.href).catch(() => {
    if (!window.isDestroyed()) window.destroy();
  });
  return window;
}

/** Untrusted sites get neither the app's preload nor its authenticated browser partition. */
export function openLinkViewer(raw: string): BrowserWindow {
  const url = safeExternalUrl(raw);
  if (!url) throw new Error("This link cannot be opened.");
  const window = new BrowserWindow({
    width: 1000,
    height: 760,
    autoHideMenuBar: true,
    title: new URL(url).hostname,
    webPreferences: {
      partition: `system-viewer-${crypto.randomUUID()}`,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      ...desktopAccessibilityWebPreferences(),
    },
  });
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  window.webContents.setWindowOpenHandler(({ url }) => {
    const external = safeExternalUrl(url);
    if (external) void shell.openExternal(external);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!safeExternalUrl(url)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!safeExternalUrl(url)) event.preventDefault();
  });
  void window.loadURL(url).catch(() => {
    if (!window.isDestroyed()) window.destroy();
  });
  return window;
}
