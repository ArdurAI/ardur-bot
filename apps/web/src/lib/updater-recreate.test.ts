import { ORPCError } from "@orpc/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/core/macro", () => ({ t: (strings: TemplateStringsArray) => strings.join("") }));

import {
  confirmUpdaterRecreate,
  isLikelyUpdaterRecreateDisconnect,
  type RecreateLastRun,
  recreateWaitTimeoutError,
} from "./updater-recreate.js";

function run(
  partial: Partial<RecreateLastRun> & Pick<RecreateLastRun, "ok" | "fromTag" | "toTag">,
): RecreateLastRun {
  return {
    finishedAt: "2026-08-27T21:00:00.000Z",
    error: null,
    restartAdvice: "",
    ...partial,
  };
}

describe("isLikelyUpdaterRecreateDisconnect", () => {
  it("recognizes common browser and Node transport failures after API recreate", () => {
    expect(isLikelyUpdaterRecreateDisconnect(new Error("Failed to fetch"))).toBe(true);
    expect(
      isLikelyUpdaterRecreateDisconnect(new Error("NetworkError when attempting to fetch")),
    ).toBe(true);
    expect(isLikelyUpdaterRecreateDisconnect(new Error("socket hang up"))).toBe(true);
    expect(
      isLikelyUpdaterRecreateDisconnect(new Error("Cannot parse response body, please check")),
    ).toBe(true);
    expect(isLikelyUpdaterRecreateDisconnect(new Error("ECONNREFUSED"))).toBe(true);
  });

  it("recognizes a proxy that lost the server or gave up waiting for it", () => {
    for (const status of [502, 503, 504, 524])
      expect(isLikelyUpdaterRecreateDisconnect(new ORPCError("BAD_GATEWAY", { status }))).toBe(
        true,
      );
  });

  it("does not treat ordinary updater errors as recreate disconnects", () => {
    expect(
      isLikelyUpdaterRecreateDisconnect(
        new ORPCError("INTERNAL_SERVER_ERROR", { message: "The updater sidecar did not respond." }),
      ),
    ).toBe(false);
    expect(isLikelyUpdaterRecreateDisconnect(new ORPCError("BAD_REQUEST"))).toBe(false);
    expect(
      isLikelyUpdaterRecreateDisconnect(new Error("The updater sidecar is not configured.")),
    ).toBe(false);
    expect(isLikelyUpdaterRecreateDisconnect("failed to fetch")).toBe(false);
    expect(isLikelyUpdaterRecreateDisconnect(null)).toBe(false);
  });
});

describe("confirmUpdaterRecreate", () => {
  it("requires an idle sidecar, matching lastRun, and a changed image tag", () => {
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-aaa",
        afterImageTag: "sha-bbb",
        running: false,
        supported: true,
        installKind: "sidecar",
        lastRun: run({ ok: true, fromTag: "sha-aaa", toTag: "sha-bbb" }),
      }),
    ).toEqual({ confirmed: true, reason: "changed" });
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-aaa",
        afterImageTag: "sha-bbb",
        running: true,
        supported: true,
        installKind: "sidecar",
        lastRun: run({ ok: true, fromTag: "sha-aaa", toTag: "sha-bbb" }),
      }),
    ).toEqual({ confirmed: false, reason: "running" });
  });

  it("does not treat a compose fallback with a changed configured tag as success", () => {
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-aaa",
        afterImageTag: "sha-bbb",
        running: false,
        supported: false,
        installKind: "compose",
        lastRun: run({ ok: true, fromTag: "sha-aaa", toTag: "sha-bbb" }),
      }),
    ).toEqual({ confirmed: false, reason: "waiting" });
  });

  it("confirms a tag move when lastRun moved from the live before-tag", () => {
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-bbb",
        afterImageTag: "sha-aaa",
        running: false,
        supported: true,
        installKind: "sidecar",
        lastRun: run({ ok: true, fromTag: "sha-bbb", toTag: "sha-aaa" }),
      }),
    ).toEqual({ confirmed: true, reason: "changed" });
  });

  it("rejects a stale env pin when recreate failed even if the tag appears to change", () => {
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-aaa",
        afterImageTag: "sha-bbb",
        running: false,
        supported: true,
        installKind: "sidecar",
        lastRun: run({
          ok: false,
          fromTag: "sha-aaa",
          toTag: "sha-bbb",
          error: "Recreate the stack failed.",
          restartAdvice:
            "Recreate the stack failed. The updater restored the previously running sha-aaa image, but could not restore the environment pin.",
        }),
      }),
    ).toEqual({ confirmed: false, reason: "failed" });
  });

  it("waits until a finished lastRun is available", () => {
    expect(
      confirmUpdaterRecreate({
        beforeImageTag: "sha-aaa",
        afterImageTag: "sha-aaa",
        running: false,
        supported: true,
        installKind: "sidecar",
        lastRun: null,
      }),
    ).toEqual({ confirmed: false, reason: "waiting" });
  });
});

describe("recreateWaitTimeoutError", () => {
  it.each([
    [true, true, "The update is taking longer than expected. Refresh this page in a few minutes."],
    [
      true,
      false,
      "The server is back, but its update service does not answer. Check the server's logs.",
    ],
    [false, false, "The server did not come back. Refresh this page."],
  ])("says what to do (server seen: %s, update service seen: %s)", (sawApi, sawSidecar, text) => {
    expect(recreateWaitTimeoutError({ sawApi, sawSidecar }).message).toBe(text);
  });
});
