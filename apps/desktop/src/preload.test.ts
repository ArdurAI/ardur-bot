import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { ArdurBotDesktop, ArdurBotSetup } from "@ardurbot/contracts";
import { describe, expect, it, vi } from "vitest";

function runPreload(
  file: string,
  ipc: { invoke?: unknown; on?: unknown; off?: unknown } = {},
  argv: string[] = [],
) {
  const invoke =
    (ipc.invoke as ReturnType<typeof vi.fn>) ?? vi.fn(async (channel: string) => ({ channel }));
  const on = (ipc.on as ReturnType<typeof vi.fn>) ?? vi.fn();
  const off = (ipc.off as ReturnType<typeof vi.fn>) ?? vi.fn();
  const exposeInMainWorld = vi.fn();
  const source = readFileSync(path.join(import.meta.dirname, file), "utf8");

  vm.runInNewContext(source, {
    process: { platform: "linux", argv },
    require(moduleName: string) {
      if (moduleName !== "electron") throw new Error(`Unexpected preload import: ${moduleName}`);
      return {
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, off, removeListener: off },
        webUtils: { getPathForFile: (file: { path?: string }) => file.path ?? "" },
      };
    },
  });

  return { invoke, on, off, exposeInMainWorld };
}

describe("desktop preload bridge", () => {
  it("exposes the scoped desktop bridges", async () => {
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs");

    expect(exposeInMainWorld).toHaveBeenCalledTimes(1);
    const [globalName, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    expect(globalName).toBe("ardurbotDesktop");
    expect(bridge.platform).toBe("linux");
    expect(Object.keys(bridge).sort()).toEqual([
      "boot",
      "customization",
      "devices",
      "dock",
      "host",
      "integrations",
      "localSettings",
      "memoryFolders",
      "notifications",
      "oauth",
      "passwordReset",
      "platform",
      "shortcuts",
      "storage",
      "system",
      "update",
      "window",
    ]);
    expect(Object.keys(bridge.window).sort()).toEqual([
      "close",
      "minimize",
      "setUnsavedChanges",
      "state",
      "toggleMaximize",
    ]);
    expect(Object.keys(bridge.update).sort()).toEqual(["check", "download", "install", "state"]);

    expect(Object.keys(bridge.host!).sort()).toEqual([
      "addDroppedRoot",
      "addRoot",
      "clear",
      "removeRoot",
      "setKeepRunning",
      "setup",
      "state",
    ]);
    await bridge.oauth.open?.("https://provider.example.com/authorize");
    await bridge.oauth.cancel?.("https://provider.example.com/authorize");
    await bridge.window.close();
    await bridge.window.minimize();
    await bridge.window.toggleMaximize();
    await bridge.window.state();
    await bridge.update.state();
    await bridge.update.check();
    await bridge.update.download();
    await bridge.update.install();
    await bridge.memoryFolders?.available();
    await bridge.memoryFolders?.select("space-fixture");
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.oauth.open",
      "desktop.oauth.cancel",
      "desktop.window.close",
      "desktop.window.minimize",
      "desktop.window.toggleMaximize",
      "desktop.window.state",
      "desktop.update.state",
      "desktop.update.check",
      "desktop.update.download",
      "desktop.update.install",
      "desktop.memoryFolders.available",
      "desktop.memoryFolders.select",
    ]);
    expect(invoke).toHaveBeenCalledWith("desktop.memoryFolders.select", "space-fixture");
    await bridge.dock?.setWaitingCount(2);
    expect(invoke).toHaveBeenCalledWith("desktop.dock.waiting", 2);
  });

  it("keeps setup off the app bridge so a connected server cannot re-point the app", () => {
    const { exposeInMainWorld } = runPreload("preload.cjs");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, Record<string, unknown>];
    expect(Object.keys(bridge).sort()).toEqual([
      "boot",
      "customization",
      "devices",
      "dock",
      "host",
      "integrations",
      "localSettings",
      "memoryFolders",
      "notifications",
      "oauth",
      "passwordReset",
      "platform",
      "shortcuts",
      "storage",
      "system",
      "update",
      "window",
    ]);
  });

  it("hands the theme to the main process for the next window", async () => {
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    await bridge.boot?.save({ theme: "light" });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop.boot.save", {
      theme: "light",
    });
  });

  it("forwards captured codes without leaking the IPC event to the renderer", () => {
    const listeners: Array<(event: unknown, callback: unknown) => void> = [];
    const on = vi.fn((_channel: string, handler: (event: unknown, callback: unknown) => void) => {
      listeners.push(handler);
    });
    const off = vi.fn();
    const { exposeInMainWorld } = runPreload("preload.cjs", { on, off });

    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    const received: unknown[] = [];
    const unsubscribe = bridge.oauth.onCallback((callback) => received.push(callback));

    expect(on).toHaveBeenCalledWith("desktop.oauth.callback", expect.any(Function));
    listeners[0]?.({ sender: "ipc-event" }, { code: "ac_123", state: "verifier_456" });
    expect(received).toEqual([{ code: "ac_123", state: "verifier_456" }]);

    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.oauth.callback", expect.any(Function));
  });
  it("passes desktop menu shortcut ids to the page without the IPC event", () => {
    const listeners: Array<(event: unknown, id: unknown) => void> = [];
    const on = vi.fn((_channel: string, handler: (event: unknown, id: unknown) => void) => {
      listeners.push(handler);
    });
    const off = vi.fn();
    const { exposeInMainWorld } = runPreload("preload.cjs", { on, off });
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    const received: unknown[] = [];
    const unsubscribe = bridge.shortcuts!.onRun((id) => received.push(id));

    expect(on).toHaveBeenCalledWith("desktop.shortcuts.run", expect.any(Function));
    listeners[0]?.({ sender: "ipc-event" }, "newBot");
    listeners[0]?.({ sender: "ipc-event" }, { id: "newBot" });
    expect(received).toEqual(["newBot"]);

    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.shortcuts.run", listeners[0]);
  });
  it("tells the page which notification was clicked, without the IPC event", () => {
    const { on, off, exposeInMainWorld } = runPreload("preload.cjs");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    const opened = vi.fn();
    const unsubscribe = bridge.notifications!.onOpen!(opened);
    expect(on).toHaveBeenCalledWith("desktop.notifications.open", expect.any(Function));
    const target = { spaceId: "space", path: "/app/bot" };
    on.mock.calls[0]?.[1]({ sender: "ipc-event" }, target);
    expect(opened).toHaveBeenCalledExactlyOnceWith(target);
    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.notifications.open", on.mock.calls[0]?.[1]);
  });
  it("exposes fixed customization operations and resolves dropped files inside preload", async () => {
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotDesktop];
    expect(Object.keys(bridge.customization!).sort()).toEqual([
      "addMarketplace",
      "applyConfig",
      "cancel",
      "configure",
      "importSkills",
      "info",
      "install",
      "installPlugin",
      "list",
      "prepare",
      "prepareDrop",
      "recoverPlugins",
      "selectPaths",
      "startOver",
      "uninstall",
      "uninstallPlugin",
    ]);
    await bridge.customization!.prepareDrop("space", {
      name: "extension.mcpb",
      path: "/fixture/extension.mcpb",
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "desktop.customization.prepareDrop",
      "space",
      "/fixture/extension.mcpb",
    );
  });
  it("forwards storage usage and cache clearing to the main process", async () => {
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [
      string,
      { storage: { usage(): Promise<unknown>; clearCaches(): Promise<unknown> } },
    ];
    await bridge.storage.usage();
    await bridge.storage.clearCaches();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.storage.usage",
      "desktop.storage.clearCaches",
    ]);
  });
});

describe("setup preload bridge", () => {
  it("exposes guided methods only with the main-process argument", async () => {
    const { exposeInMainWorld, invoke, on, off } = runPreload("setup-preload.cjs", {}, [
      "--ardurbot-guided-setup",
    ]);
    const bridge = exposeInMainWorld.mock.calls[0]![1] as ArdurBotSetup;
    expect(bridge.guidedSetup).toBeDefined();
    await bridge.guidedSetup!.snapshot();
    await bridge.guidedSetup!.retry("database");
    await bridge.guidedSetup!.getStartup();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.guidedSetup.snapshot",
      "desktop.guidedSetup.retry",
      "desktop.guidedSetup.startupState",
    ]);
    const unsubscribe = bridge.guidedSetup!.onChange(() => undefined);
    expect(on).toHaveBeenCalledWith("desktop.guidedSetup.changed", expect.any(Function));
    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.guidedSetup.changed", expect.any(Function));
  });
  it("exposes only the first-run setup operations", async () => {
    const { invoke, on, exposeInMainWorld } = runPreload("setup-preload.cjs");

    expect(exposeInMainWorld).toHaveBeenCalledTimes(1);
    const [globalName, bridge] = exposeInMainWorld.mock.calls[0] as [string, ArdurBotSetup];
    expect(globalName).toBe("ardurbotSetup");
    expect(bridge.platform).toBe("linux");
    expect(Object.keys(bridge).sort()).toEqual([
      "back",
      "openLink",
      "platform",
      "quit",
      "save",
      "stack",
      "state",
      "test",
    ]);
    expect(Object.keys(bridge.stack).sort()).toEqual(["onChange", "reset", "start", "state"]);

    await bridge.state();
    await bridge.test("http://127.0.0.1:5173");
    await bridge.save({ mode: "new", serverUrl: "http://127.0.0.1:5173" });
    await bridge.back();
    await bridge.quit();
    await bridge.openLink("orbstack");
    await bridge.stack.state();
    await bridge.stack.start();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.setup.state",
      "desktop.setup.test",
      "desktop.setup.save",
      "desktop.setup.back",
      "desktop.setup.quit",
      "desktop.setup.openLink",
      "desktop.setup.stack.state",
      "desktop.setup.stack.start",
    ]);
    expect(invoke).toHaveBeenCalledWith("desktop.setup.openLink", "orbstack");

    const listener = vi.fn();
    bridge.stack.onChange(listener);
    const [channel, handler] = on.mock.calls.at(-1) as [string, (...args: unknown[]) => void];
    expect(channel).toBe("desktop.setup.stack.changed");
    handler({}, { phase: "pulling" });
    expect(listener).toHaveBeenCalledWith({ phase: "pulling" });
  });
});

it("turns a safe folder reply into a renderer error without logging it again", async () => {
  const invoke = vi.fn(async () => ({ error: "Set up this computer first." }));
  const { exposeInMainWorld } = runPreload("preload.cjs", { invoke });
  const bridge = exposeInMainWorld.mock.calls[0]![1] as ArdurBotDesktop;
  await expect(bridge.host!.addRoot()).rejects.toThrow("Set up this computer first.");
});
