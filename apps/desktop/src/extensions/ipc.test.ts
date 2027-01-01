import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  open: vi.fn(),
  failure: "",
}));
vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => "/fixture" },
  dialog: { showOpenDialog: fake.open },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) =>
      fake.handlers.set(name, handler),
  },
  safeStorage: {},
}));
const locked = "Unlock this computer's password store, then quit and reopen the app.";
vi.mock("./store.js", () => ({
  ExtensionStore: class {
    async recover() {
      if (fake.failure) throw new Error(fake.failure);
    }
    async startOver() {
      fake.failure = "";
    }
    async list() {
      return [];
    }
  },
}));
vi.mock("./plugin-store.js", () => ({
  NativePluginStore: class {
    async recover() {}
  },
}));

import { installCustomizationIpc } from "./ipc.js";

const target = "http://127.0.0.1:4000";
function fixture() {
  const fetch = vi.fn(async (_url: string, _init: { headers: object; body: string }) =>
    Response.json({ json: { userId: "user", spaceId: "space" } }),
  );
  const mainFrame = { url: `${target}/app` };
  const webContents = { id: 1, mainFrame, session: { fetch } };
  installCustomizationIpc({
    window: () => ({ webContents }) as unknown as BrowserWindow,
    target: () => target,
  });
  const call = (name: string, ...args: unknown[]) =>
    fake.handlers.get(`desktop.customization.${name}`)!(
      { sender: webContents, senderFrame: mainFrame },
      ...args,
    );
  return { call, fetch, webContents };
}
beforeEach(() => {
  fake.handlers.clear();
  fake.open.mockReset();
  fake.failure = locked;
});

it("applies tool server settings while the system's secure storage is locked", async () => {
  const f = fixture();
  await f.call("applyConfig", "space", "preview");
  expect(f.fetch).toHaveBeenCalledOnce();
  const [url, init] = f.fetch.mock.calls[0]!;
  expect(url).toBe(`${target}/rpc/developer/apply`);
  expect(init.headers).toMatchObject({ "x-ardurbot-space-id": "space" });
  expect(JSON.parse(init.body)).toEqual({ json: { previewId: "preview", placement: "host" } });
  // Extensions keep their settings in that storage, so they still wait for it.
  await expect(f.call("list", "space")).rejects.toThrow(locked);
});

it("refuses a page that is not the app's own", async () => {
  const f = fixture();
  await expect(
    fake.handlers.get("desktop.customization.applyConfig")!(
      { sender: f.webContents, senderFrame: { url: "https://else.example.test/" } },
      "space",
      "preview",
    ),
  ).rejects.toThrow("Customization is unavailable here.");
  expect(f.fetch).not.toHaveBeenCalled();
});

it("reaches the store to start over although its settings cannot be opened", async () => {
  const f = fixture();
  await expect(f.call("list", "space")).rejects.toThrow(locked);
  await f.call("startOver", "space");
  await expect(f.call("list", "space")).resolves.toEqual([]);
});

it("starts over although the store is already in use", async () => {
  const f = fixture();
  fake.failure = "";
  await f.call("list", "space");
  fake.failure = locked;
  await f.call("startOver", "space");
  expect(fake.failure).toBe("");
});

it("says whether a folder was chosen for a marketplace", async () => {
  const f = fixture();
  fake.open.mockResolvedValue({ canceled: true, filePaths: [] });
  await expect(f.call("addMarketplace", "space")).resolves.toBe(false);
  expect(f.fetch).not.toHaveBeenCalled();

  const folder = await mkdtemp(path.join(tmpdir(), "marketplace-fixture-"));
  try {
    await writeFile(path.join(folder, "marketplace.json"), "{}");
    fake.open.mockResolvedValue({ canceled: false, filePaths: [folder] });
    await expect(f.call("addMarketplace", "space")).resolves.toBe(true);
    expect(f.fetch.mock.calls[0]![0]).toBe(`${target}/rpc/plugins/addMarketplace`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
