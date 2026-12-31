import { createHash, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { request } from "node:https";
import { beforeAll, expect, it, vi } from "vitest";
import { generateInstanceCertificate } from "../../api/src/instance-certificate.js";
import { HOME_CHANGED, pinnedPost } from "./transport.js";

vi.mock("node:https", () => ({ request: vi.fn() }));
let raw: Buffer;
let pin: string;
beforeAll(async () => {
  raw = new X509Certificate((await generateInstanceCertificate()).certificate).raw;
  pin = createHash("sha256").update(raw).digest("hex");
});
function connection(
  fingerprint: string,
  path = "request",
  peer: { raw?: Buffer; authorized: boolean } = { raw, authorized: false },
) {
  const req = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy: vi.fn((error: Error) => {
      req.emit("error", error);
      req.emit("close");
    }),
  });
  const socket = Object.assign(new EventEmitter(), {
    authorized: peer.authorized,
    getPeerCertificate: () => ({ raw: peer.raw }),
  });
  vi.mocked(request).mockReturnValue(req as never);
  const result = pinnedPost(`https://home.example.test/device/${path}`, fingerprint, {
    task: "private",
  });
  req.emit("socket", socket);
  return { result, req, socket };
}
it("sends nothing before the TLS certificate pin check", async () => {
  const f = connection(pin);
  expect(f.req.end).not.toHaveBeenCalled();
  f.socket.emit("secureConnect");
  expect(f.req.end).toHaveBeenCalledWith('{"task":"private"}');
  const callback = vi.mocked(request).mock.calls.at(-1)?.[2] as (res: EventEmitter) => void;
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  callback(res);
  res.emit("data", Buffer.from('{"ok":true}'));
  res.emit("end");
  f.req.emit("close");
  expect(await f.result).toEqual({ ok: true });
});
it("does not send headers or body after a wrong pin", async () => {
  const f = connection("0".repeat(64));
  const rejected = expect(f.result).rejects.toMatchObject({ exitCode: 2 });
  f.socket.emit("secureConnect");
  await rejected;
  expect(f.req.end).not.toHaveBeenCalled();
});

it.each(["nonce", "pair", "code", "claim", "request"])(
  "rejects a system-authorized certificate with a different pin on /device/%s",
  async (path) => {
    const f = connection("0".repeat(64), path, { raw, authorized: true });
    const rejected = expect(f.result).rejects.toMatchObject({
      message: HOME_CHANGED,
      exitCode: 2,
    });
    f.socket.emit("secureConnect");
    await rejected;
    expect(f.req.destroy).toHaveBeenCalled();
    expect(f.req.end).not.toHaveBeenCalled();
  },
);
it.each([undefined, Buffer.from("not a certificate")])(
  "fails closed when an authorized peer provides no usable leaf certificate",
  async (peerRaw) => {
    const f = connection(pin, "nonce", { raw: peerRaw, authorized: true });
    const rejected = expect(f.result).rejects.toMatchObject({ message: HOME_CHANGED, exitCode: 2 });
    f.socket.emit("secureConnect");
    await rejected;
    expect(f.req.end).not.toHaveBeenCalled();
  },
);
it("aborts a deadline request without sending application data", async () => {
  const controller = new AbortController();
  const req = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy: vi.fn((error: Error) => {
      req.emit("error", error);
      req.emit("close");
    }),
  });
  vi.mocked(request).mockReturnValue(req as never);
  const result = pinnedPost("https://home.example.test/device/request", pin, {}, controller.signal);
  const rejected = expect(result).rejects.toThrow();
  controller.abort();
  expect(req.destroy).toHaveBeenCalledOnce();
  await rejected;
  expect(req.destroy).toHaveBeenCalledOnce();
  expect(req.end).not.toHaveBeenCalled();
});

it.each([
  ["pair", 401, "This action is unavailable from this device.", "This pairing code has expired"],
  ["request", 403, "This record is unavailable from this device.", "Not found, or not sent"],
  ["request", 403, "This action is unavailable from this device.", "This action is unavailable"],
  ["request", 403, "This device is no longer available.", "This device is unavailable; pair it"],
  ["request", 401, "This device is unavailable; pair it again at home.", "pair it again at home"],
  ["request", 403, "This device is not allowed to send this request.", "check its permissions"],
  ["request", 403, "Ask the owner to approve this device in Account settings.", "The owner must"],
  ["request", 403, "This task is unavailable on this device.", "Task not found, or this device"],
  ["request", 403, "This bot is unavailable; choose another bot.", "choose one from ardur bots"],
  ["request", 400, "Choose a bot before sending this task.", "There is no bot at home yet"],
  ["request", 403, "Dispatch is off on this computer.", "Sending tasks is switched off at home"],
  ["request", 429, "Private text", "Home is busy"],
  ["request", 500, "Private text", "Home could not finish"],
])("explains a refusal in its own words: %s %i %s", async (path, statusCode, message, expected) => {
  const f = connection(pin, path);
  f.socket.emit("secureConnect");
  const callback = vi.mocked(request).mock.calls.at(-1)?.[2] as (res: EventEmitter) => void;
  const res = Object.assign(new EventEmitter(), { statusCode });
  callback(res);
  const rejected = expect(f.result).rejects.toMatchObject({
    message: expect.stringContaining(expected),
    status: statusCode,
  });
  res.emit("data", Buffer.from(JSON.stringify({ message })));
  res.emit("end");
  await rejected;
});
