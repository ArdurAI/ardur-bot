import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => unknown>(),
  ask: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, run: (event: unknown) => unknown) => fake.handlers.set(name, run),
  },
  dialog: { showMessageBox: fake.ask },
}));

import type { OwnServer } from "./password-reset.js";
import { installPasswordReset } from "./password-reset.js";
import { askPasswordReset } from "./password-reset-question.js";

const ORIGIN = "http://127.0.0.1:45100";
const TOKEN = "ab".repeat(24);

beforeEach(() => vi.clearAllMocks());

function fixture({
  session = null as unknown,
  page = `${ORIGIN}/forgot-password`,
  account = "owner@example.test" as string | null,
} = {}) {
  const frame = { url: page };
  const loadURL = vi.fn(async (_url: string) => undefined);
  const webContents = {
    mainFrame: frame,
    session: { fetch: vi.fn(async () => Response.json(session)) },
  };
  const window = { isDestroyed: () => false, loadURL, webContents } as unknown as BrowserWindow;
  const ask = vi.fn(async (question: "account" | "token") =>
    question === "account" ? account : TOKEN,
  );
  let server: OwnServer | null = { origin: ORIGIN, ask };
  installPasswordReset({ window: () => window, server: () => server });
  const event = { sender: webContents, senderFrame: frame as unknown };
  const call = (name: string, from: unknown = event) =>
    Promise.resolve(fake.handlers.get(`desktop.passwordReset.${name}`)!(from));
  return {
    ask,
    event,
    loadURL,
    available: (from?: unknown) => call("available", from),
    start: async (from?: unknown) => call("start", from),
    leave: () => {
      server = null;
    },
  };
}

it("names the account, and opens the page for the new password only after a yes", async () => {
  const app = fixture();
  expect(await app.available()).toBe(true);
  fake.ask.mockResolvedValueOnce({ response: 0 });
  await app.start();
  expect(fake.ask.mock.calls[0]![1]).toMatchObject({
    detail: "This is for owner@example.test. All sign-ins of this account end.",
    defaultId: 0,
    cancelId: 0,
  });
  expect(app.ask.mock.calls).toEqual([["account"]]);
  expect(app.loadURL).not.toHaveBeenCalled();

  fake.ask.mockResolvedValueOnce({ response: 1 });
  expect(await app.start()).toBeUndefined();
  expect(app.loadURL).toHaveBeenCalledWith(`${ORIGIN}/reset-password?token=${TOKEN}`);
});

it("refuses a frame, the page of another server, and an app that shows another server", async () => {
  const app = fixture();
  const inFrame = { ...app.event, senderFrame: { url: `${ORIGIN}/forgot-password` } };
  expect(await app.available(inFrame)).toBe(false);
  await expect(app.start(inFrame)).rejects.toThrow("Could not reset password");
  app.leave();
  expect(await app.available()).toBe(false);
  await expect(app.start()).rejects.toThrow("Could not reset password");
  const other = fixture({ page: "https://bot.example.test/forgot-password" });
  expect(await other.available()).toBe(false);
  await expect(other.start()).rejects.toThrow("Could not reset password");
  expect(fake.ask).not.toHaveBeenCalled();
});

it("refuses somebody who is signed in, and a server without an owner", async () => {
  await expect(fixture({ session: { user: {} } }).start()).rejects.toThrow();
  await expect(fixture({ account: null }).start()).rejects.toThrow();
  expect(fake.ask).not.toHaveBeenCalled();
});

it("asks one question at a time, and stops when the app shows another server by then", async () => {
  const app = fixture();
  let answer!: (value: { response: number }) => void;
  fake.ask.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  const first = app.start();
  await vi.waitFor(() => expect(fake.ask).toHaveBeenCalledOnce());
  await app.start();
  expect(fake.ask).toHaveBeenCalledOnce();
  app.leave();
  answer({ response: 1 });
  await first;
  expect(app.loadURL).not.toHaveBeenCalled();
});

it("takes only the answer to its own question, and gives up after a while", async () => {
  const api = Object.assign(new EventEmitter(), { send: vi.fn() });
  const asked = askPasswordReset(api as unknown as ChildProcess, "token", "mine");
  expect(api.send.mock.calls[0]![0]).toEqual({ passwordReset: "token", id: "mine" });
  api.emit("message", { passwordReset: "answer", id: "other", value: "wrong" });
  api.emit("message", { type: "host-state" });
  api.emit("message", { passwordReset: "answer", id: "mine", value: TOKEN });
  expect(await asked).toBe(TOKEN);
  expect(api.listenerCount("message")).toBe(0);
  await expect(
    askPasswordReset(api as unknown as ChildProcess, "token", "late", 5),
  ).rejects.toThrow("The API did not answer.");
});
