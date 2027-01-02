import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, value?: unknown) => unknown>(),
  show: vi.fn(),
  supported: true,
  fail: false,
  shown: null as EventEmitter | null,
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (event: IpcMainInvokeEvent, value?: unknown) => unknown) =>
      fake.handlers.set(name, handler),
  },
  Notification: class extends EventEmitter {
    static isSupported() {
      return fake.supported;
    }
    show() {
      fake.show();
      fake.shown = this;
      this.emit(fake.fail ? "failed" : "show");
    }
  },
}));

import { installDesktopNotifications, validDesktopNotification } from "./notifications.js";

beforeEach(() => {
  vi.clearAllMocks();
  fake.handlers.clear();
  fake.supported = true;
  fake.fail = false;
});
it("accepts bounded notification content and rejects untrusted IPC senders", async () => {
  const frame = { url: "https://app.example.test/app" };
  const contents = { mainFrame: frame };
  const window = {
    webContents: contents,
    show: vi.fn(),
    focus: vi.fn(),
  } as unknown as BrowserWindow;
  installDesktopNotifications({ window: () => window, target: () => "https://app.example.test" });
  const message = { title: "Finished", body: "", threadId: "thread" };
  expect(validDesktopNotification({ ...message, title: "x".repeat(201) })).toBe(false);
  const show = fake.handlers.get("desktop.notifications.show")!;
  expect(await show({ sender: {}, senderFrame: frame } as IpcMainInvokeEvent, message)).toBe(false);
  expect(
    await show(
      {
        sender: contents,
        senderFrame: { url: "https://other.example.test" },
      } as IpcMainInvokeEvent,
      message,
    ),
  ).toBe(false);
  expect(fake.show).not.toHaveBeenCalled();
  expect(await show({ sender: contents, senderFrame: frame } as IpcMainInvokeEvent, message)).toBe(
    true,
  );
  fake.fail = true;
  expect(await show({ sender: contents, senderFrame: frame } as IpcMainInvokeEvent, message)).toBe(
    false,
  );
});

it("opens the chat of a clicked notification, and only a page of the same server", async () => {
  const frame = { url: "https://app.example.test/app" };
  let address = "https://app.example.test/app/board";
  const send = vi.fn();
  const contents = { mainFrame: frame, getURL: () => address, send };
  const window = {
    webContents: contents,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
  installDesktopNotifications({
    window: () => window as unknown as BrowserWindow,
    target: () => "https://app.example.test",
  });
  const show = fake.handlers.get("desktop.notifications.show")!;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const message = { title: "Finished", body: "", threadId: "thread" };
  const target = { spaceId: "space", path: "/app/bot" };
  const click = async (value: unknown) => {
    send.mockClear();
    expect(await show(event, value)).toBe(true);
    fake.shown!.emit("click");
  };

  await click({ ...message, target });
  expect(window.restore).toHaveBeenCalledOnce();
  expect(window.focus).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledExactlyOnceWith("desktop.notifications.open", target);

  for (const other of [undefined, null, { spaceId: "space" }, { ...target, path: "//other" }]) {
    await click({ ...message, target: other });
    expect(send).not.toHaveBeenCalled();
  }
  address = "https://other.example.test/app";
  await click({ ...message, target });
  expect(send).not.toHaveBeenCalled();
  expect(window.focus).toHaveBeenCalledTimes(6);
});
