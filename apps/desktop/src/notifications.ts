import type { NotificationTarget } from "@ardurbot/contracts";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { ipcMain, Notification } from "electron";

export function validDesktopNotification(
  value: unknown,
): value is { title: string; body: string; threadId: string } {
  if (!value || typeof value !== "object") return false;
  return (
    "title" in value &&
    typeof value.title === "string" &&
    value.title.length > 0 &&
    value.title.length <= 200 &&
    "body" in value &&
    typeof value.body === "string" &&
    value.body.length <= 1024 &&
    "threadId" in value &&
    typeof value.threadId === "string" &&
    value.threadId.length <= 200
  );
}

/** Only a page of the app itself. Without one, a click just brings the window forward. */
export function notificationTarget(value: unknown): NotificationTarget | null {
  const target = value && typeof value === "object" && "target" in value ? value.target : null;
  if (!target || typeof target !== "object") return null;
  if (!("spaceId" in target) || !("path" in target)) return null;
  const { spaceId, path } = target;
  if (typeof spaceId !== "string" || typeof path !== "string") return null;
  if (!spaceId || spaceId.length > 200 || path.length > 500) return null;
  return path.startsWith("/app/") ? { spaceId, path } : null;
}

export function installDesktopNotifications(options: {
  window: () => BrowserWindow | null;
  target: () => string | null;
}) {
  const active = new Set<Notification>();
  function trusted(event: IpcMainInvokeEvent) {
    const window = options.window();
    const target = options.target();
    return (
      !!window &&
      !!target &&
      event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame &&
      new URL(event.senderFrame.url).origin === new URL(target).origin
    );
  }
  ipcMain.handle(
    "desktop.notifications.supported",
    (event) => trusted(event) && Notification.isSupported(),
  );
  ipcMain.handle("desktop.notifications.show", async (event, value: unknown) => {
    if (!trusted(event) || !Notification.isSupported() || !validDesktopNotification(value))
      return false;
    const target = notificationTarget(value);
    const origin = new URL(event.senderFrame!.url).origin;
    const notification = new Notification({ title: value.title, body: value.body });
    active.add(notification);
    notification.once("close", () => active.delete(notification));
    notification.once("click", () => {
      active.delete(notification);
      const window = options.window();
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      // The app may be connected to another server by now, which does not know this chat.
      if (target && new URL(window.webContents.getURL()).origin === origin)
        window.webContents.send("desktop.notifications.open", target);
    });
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        active.delete(notification);
        resolve(false);
      }, 3000);
      notification.once("show", () => {
        clearTimeout(timer);
        resolve(true);
      });
      notification.once("failed", () => {
        clearTimeout(timer);
        active.delete(notification);
        resolve(false);
      });
      notification.show();
    });
  });
}
