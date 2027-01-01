import { describe, expect, it, vi } from "vitest";
import { saveModelOAuth, waitForModelOAuthCompletion } from "./model-oauth.js";

describe("waitForModelOAuthCompletion", () => {
  it("stops polling when its signal is aborted", async () => {
    const complete = vi.fn().mockResolvedValue({ status: "pending" as const });
    const controller = new AbortController();
    const polling = waitForModelOAuthCompletion(complete, {
      signal: controller.signal,
      pollIntervalMs: 60_000,
    });

    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(polling).rejects.toBeDefined();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("returns readiness without another poll", async () => {
    const complete = vi.fn().mockResolvedValue({ status: "ready" as const });

    await expect(waitForModelOAuthCompletion(complete)).resolves.toEqual({
      status: "ready",
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("asks again after a lost request", async () => {
    const restarting = Object.assign(new Error("Bad gateway"), { code: "BAD_GATEWAY" });
    const complete = vi.fn().mockResolvedValue({ status: "ready" as const });
    complete.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    complete.mockRejectedValueOnce(restarting);

    await expect(waitForModelOAuthCompletion(complete, { pollIntervalMs: 0 })).resolves.toEqual({
      status: "ready",
    });
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("stops at once when the server refuses", async () => {
    const refusal = Object.assign(new Error("Sign in again."), { code: "UNAUTHORIZED" });
    const complete = vi.fn().mockRejectedValue(refusal);

    await expect(waitForModelOAuthCompletion(complete, { pollIntervalMs: 0 })).rejects.toBe(
      refusal,
    );
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("stops after the configured attempt limit", async () => {
    const complete = vi.fn().mockResolvedValue({ status: "pending" as const });

    await expect(
      waitForModelOAuthCompletion(complete, { attempts: 2, pollIntervalMs: 0 }),
    ).rejects.toThrow("timed out");
    expect(complete).toHaveBeenCalledTimes(2);
  });
});

describe("saveModelOAuth", () => {
  it("asks again after a lost answer and while the first request is worked on", async () => {
    const finish = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(Object.assign(new Error("Not yet"), { code: "CONFLICT" }))
      .mockResolvedValue("saved");
    await expect(saveModelOAuth(finish, { pollIntervalMs: 0 })).resolves.toBe("saved");
    expect(finish).toHaveBeenCalledTimes(3);
  });

  it("stops at once when the server refuses", async () => {
    const refused = Object.assign(new Error("Sign-in session not found."), { code: "NOT_FOUND" });
    const finish = vi.fn().mockRejectedValue(refused);
    await expect(saveModelOAuth(finish, { pollIntervalMs: 0 })).rejects.toBe(refused);
    expect(finish).toHaveBeenCalledOnce();
  });

  it("gives up after the attempt limit", async () => {
    const lost = new TypeError("Failed to fetch");
    const finish = vi.fn().mockRejectedValue(lost);
    await expect(saveModelOAuth(finish, { attempts: 2, pollIntervalMs: 0 })).rejects.toBe(lost);
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it("does not ask again after Cancel", async () => {
    const controller = new AbortController();
    const finish = vi.fn(async () => {
      controller.abort();
      throw new TypeError("Failed to fetch");
    });
    await expect(saveModelOAuth(finish, { signal: controller.signal })).rejects.toBeDefined();
    expect(finish).toHaveBeenCalledOnce();
  });
});
