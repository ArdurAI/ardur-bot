import { describe, expect, it, vi } from "vitest";
import { deviceRpc, dispatchClient, dispatchStatus } from "./dispatch";
import type { NativeDevices, PairedHome } from "./dispatch-client";
import {
  createDispatchClient,
  DEVICE_HOME_KEY,
  dispatchReceiptLabel,
  HOME_CHANGED,
  HOME_UNREACHABLE,
  WAITING_FOR_HOME,
} from "./dispatch-client";
import { resetI18nForTests } from "./i18n";

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

function fixture(platform?: "ios" | "android") {
  const keys = {
    handle: "native-key",
    publicKey: "public",
    presencePublicKey: "presence-public",
    publicKeyFingerprint: "fingerprint",
  };
  const home: PairedHome = {
    url: "https://home.test",
    instanceId: "home",
    fingerprint: "a".repeat(64),
    certificateFingerprint: "b".repeat(64),
    homeName: "Test home",
    grantId: "phone",
    spaceId: "space",
    keys,
  };
  const values = new Map([[DEVICE_HOME_KEY, JSON.stringify(home)]]);
  const bodies: Array<Record<string, unknown>> = [];
  let offline = false;
  let changed = false;
  const native: NativeDevices = {
    nonce: () => "random-client-nonce",
    createKeys: vi.fn(async () => keys),
    sign: vi.fn(async () => "signature"),
    verifyHome: vi.fn(async () => true),
    scanQr: vi.fn(),
    request: vi.fn(async (url, _pin, body) => {
      if (offline) throw new Error("offline");
      const parsed = JSON.parse(body);
      bodies.push(parsed);
      if (url.endsWith("/nonce"))
        return {
          status: 200,
          body: JSON.stringify({
            instanceId: "home",
            fingerprint: changed ? "different" : home.fingerprint,
            certificate: "certificate",
            signature: "server-proof",
            nonce: "server-nonce",
            timestamp: 123,
          }),
        };
      return {
        status: 200,
        body: JSON.stringify({
          taskId: "task",
          runId: "run",
          threadId: "thread",
          botId: "bot",
          state: "accepted",
          cancelRequested: false,
        }),
      };
    }),
  };
  const storage = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => {
      values.set(key, value);
    },
    remove: async (key: string) => {
      values.delete(key);
    },
  };
  const status = vi.fn();
  const client = createDispatchClient(native, storage, status, platform);
  return {
    native,
    storage,
    home,
    status,
    client,
    values,
    bodies,
    offline: (v: boolean) => {
      offline = v;
    },
    changed: () => {
      changed = true;
    },
  };
}
describe("mobile Dispatch", () => {
  it("stops the latest paired task even if the previous snapshot arrives last", async () => {
    const { home } = fixture();
    const target = { botId: "worker" };
    const snapshot = (taskId: string) => ({ run: { id: taskId, taskId }, messages: [] });
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    const previous = new Promise<ReturnType<typeof snapshot>>((resolve) => {
      finish = resolve;
    });
    const request = vi
      .spyOn(dispatchClient, "request")
      .mockReturnValueOnce(previous)
      .mockResolvedValueOnce(snapshot("current"))
      .mockResolvedValue([]);
    const pending = vi.spyOn(dispatchClient, "pending").mockResolvedValue(null);
    try {
      const first = deviceRpc(home, "threads/get", target);
      await deviceRpc(home, "threads/get", target);
      finish(snapshot("previous"));
      await first;
      await deviceRpc(home, "threads/stop", target);
      expect
        .soft(request.mock.calls.filter(([operation]) => operation === "stop"))
        .toEqual([["stop", { taskId: "current" }]]);
      request.mockClear();
      await deviceRpc({ ...home, grantId: "another" }, "threads/stop", target);
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
      pending.mockRestore();
    }
  });

  it("stops the task from a slow first read when the later read fails", async () => {
    const { home } = fixture();
    const target = { botId: "slow-worker" };
    const snapshot = (taskId: string) => ({ run: { id: taskId, taskId }, messages: [] });
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    const slow = new Promise<ReturnType<typeof snapshot>>((resolve) => {
      finish = resolve;
    });
    const request = vi
      .spyOn(dispatchClient, "request")
      .mockReturnValueOnce(slow)
      .mockRejectedValueOnce(new Error("home unreachable"))
      .mockResolvedValue([]);
    const pending = vi.spyOn(dispatchClient, "pending").mockResolvedValue(null);
    try {
      const first = deviceRpc(home, "threads/get", target);
      await expect(deviceRpc(home, "threads/get", target)).rejects.toThrow("home unreachable");
      finish(snapshot("shown"));
      await first;
      await deviceRpc(home, "threads/stop", target);
      expect(request.mock.calls.filter(([operation]) => operation === "stop")).toEqual([
        ["stop", { taskId: "shown" }],
      ]);
    } finally {
      request.mockRestore();
      pending.mockRestore();
    }
  });

  it("keeps the latest bot's dispatch status when an old task lookup finishes last", async () => {
    const { home } = fixture();
    let finish!: (value: unknown) => void;
    const slow = new Promise((resolve) => {
      finish = resolve;
    });
    const tasks = vi
      .fn()
      .mockReturnValueOnce(slow)
      .mockResolvedValue([{ botId: "b", state: "done" }]);
    const request = vi
      .spyOn(dispatchClient, "request")
      .mockImplementation(async (operation) => (operation === "tasks" ? tasks() : []));
    const pending = vi.spyOn(dispatchClient, "pending").mockResolvedValue(null);
    try {
      const previous = deviceRpc(home, "threads/get", { botId: "a" });
      await vi.waitFor(() => expect(tasks).toHaveBeenCalledOnce());
      await deviceRpc(home, "threads/get", { botId: "b" });
      expect(dispatchStatus()).toBe("Done");
      finish([{ botId: "a", state: "running" }]);
      await previous;
      expect(dispatchStatus()).toBe("Done");
    } finally {
      request.mockRestore();
      pending.mockRestore();
    }
  });

  it("retains the client nonce across an unreachable home and an app restart", async () => {
    const f = fixture();
    f.offline(true);
    await expect(f.client.send({ botId: "bot", text: "Hello" })).rejects.toThrow(
      "Home unreachable",
    );
    expect(f.status).toHaveBeenLastCalledWith(WAITING_FOR_HOME);
    expect(f.status).not.toHaveBeenCalledWith("Accepted");
    const nonce = (await f.client.pending())?.clientNonce;
    f.offline(false);
    const restarted = createDispatchClient(f.native, f.storage, f.status);
    expect((await restarted.retry())?.state).toBe("accepted");
    expect((f.bodies.at(-1)!.body as { clientNonce: string }).clientNonce).toBe(nonce);
    expect(f.status).toHaveBeenLastCalledWith("Accepted");
    expect(await restarted.pending()).toBeNull();
  });
  it("does not replace unsent work when the composer changes", async () => {
    const f = fixture();
    f.offline(true);
    await expect(f.client.send({ text: "Original", botId: "bot" })).rejects.toThrow();
    await expect(f.client.send({ text: "Changed", botId: "bot" })).rejects.toThrow(
      "retry or discard",
    );
    expect((await f.client.pending())?.text).toBe("Original");
    await f.client.discard();
    expect(await f.client.pending()).toBeNull();
  });
  it("requires re-pairing when the same URL has a different home identity", async () => {
    const f = fixture();
    f.changed();
    await expect(f.client.request("tasks")).rejects.toThrow(HOME_CHANGED);
    expect(f.native.sign).not.toHaveBeenCalled();
  });
  it("says so when the connection breaks in the middle of a request", async () => {
    const f = fixture();
    vi.mocked(f.native.sign).mockImplementation(async () => {
      f.offline(true);
      return "signature";
    });
    await expect(f.client.request("tasks")).rejects.toThrow(HOME_UNREACHABLE);
    expect(f.status).toHaveBeenLastCalledWith(HOME_UNREACHABLE);
    // It goes away once the home answers again.
    vi.mocked(f.native.sign).mockResolvedValue("signature");
    f.offline(false);
    await f.client.request("tasks");
    expect(f.status).toHaveBeenLastCalledWith(null);
  });
  it("speaks the app's language when the home does not answer", async () => {
    resetI18nForTests("ru");
    try {
      const f = fixture();
      f.offline(true);
      const text = "Домашний компьютер недоступен. Проверьте, что Ardur запущен.";
      await expect(f.client.request("tasks")).rejects.toThrow(text);
      // The banner translates it itself, also after a change of the language.
      expect(f.status).toHaveBeenLastCalledWith(HOME_UNREACHABLE);
    } finally {
      resetI18nForTests();
    }
  });
  it("requires a fresh home signature and uses the protected key only for presence", async () => {
    const f = fixture();
    await f.client.request("presence");
    expect(f.native.verifyHome).toHaveBeenCalled();
    expect(f.native.sign).toHaveBeenCalledWith("native-key", expect.any(String), true);
    await f.client.request("tasks");
    expect(f.native.sign).toHaveBeenLastCalledWith("native-key", expect.any(String), false);
    expect(JSON.stringify(f.bodies)).not.toContain("session");
    expect(JSON.stringify(f.bodies)).not.toContain("authorization");
  });
});

it("labels a stop only after home confirms it", () => {
  expect(dispatchReceiptLabel({ state: "running", cancelRequested: true })).toBe("Stopping");
  expect(dispatchReceiptLabel({ state: "stopped", cancelRequested: true })).toBe("Stopped");
  expect(dispatchReceiptLabel({ state: "done", cancelRequested: true })).toBe("Done");
});

describe.each(["ios", "android"] as const)("%s pin refusal at the native bridge", (platform) => {
  it.each(["nonce", "pair", "code", "claim", "request"])(
    "keeps the exact certificate pin and stops on /device/%s",
    async (blockedPath) => {
      const f = fixture(platform);
      const acceptedPaths: string[] = [];
      const payload = {
        version: 1,
        challenge: "c".repeat(32),
        instanceId: f.home.instanceId,
        homeName: f.home.homeName,
        fingerprint: f.home.fingerprint,
        certificateFingerprint: f.home.certificateFingerprint,
        hints: [f.home.url],
      };
      const storedHome = f.values.get(DEVICE_HOME_KEY);
      vi.mocked(f.native.request).mockImplementation(async (url, pin) => {
        expect(pin).toBe(f.home.certificateFingerprint);
        const path = new URL(url).pathname.split("/").at(-1)!;
        // A native TLS rejection happens before this request's HTTP data leaves.
        if (path === blockedPath) throw new Error(HOME_CHANGED);
        acceptedPaths.push(path);
        if (path === "nonce")
          return {
            status: 200,
            body: JSON.stringify({
              instanceId: f.home.instanceId,
              fingerprint: f.home.fingerprint,
              certificate: "certificate",
              signature: "valid-relayed-home-proof",
              nonce: "server-nonce",
              timestamp: 123,
            }),
          };
        return {
          status: 200,
          body: JSON.stringify(
            path === "code" ? { pendingId: "pending" } : { grantId: "grant", spaceId: "space" },
          ),
        };
      });
      const attempt = async () => {
        if (blockedPath === "request") return f.client.request("tasks");
        const pairing = await f.client.pair(
          payload,
          f.home.url,
          blockedPath === "code" || blockedPath === "claim" ? "TESTCODE" : undefined,
        );
        if (pairing.poll) return pairing.poll();
        return pairing;
      };
      await expect(attempt()).rejects.toThrow(HOME_CHANGED);
      expect(acceptedPaths).not.toContain(blockedPath);
      expect(f.values.get(DEVICE_HOME_KEY)).toBe(storedHome);
      expect(f.native.request).toHaveBeenCalled();
      for (const [, pin] of vi.mocked(f.native.request).mock.calls)
        expect(pin).toBe(f.home.certificateFingerprint);
      if (blockedPath === "nonce") {
        expect(f.native.verifyHome).not.toHaveBeenCalled();
        expect(f.native.createKeys).not.toHaveBeenCalled();
        expect(f.native.sign).not.toHaveBeenCalled();
        expect(f.native.request).toHaveBeenCalledTimes(1);
      } else {
        // Even a valid signed home proof cannot waive the next connection's pin.
        expect(f.native.verifyHome).toHaveBeenCalled();
      }
    },
  );
});
