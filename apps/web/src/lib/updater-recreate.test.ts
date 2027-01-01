import { ORPCError } from "@orpc/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/core/macro", () => ({ t: (strings: TemplateStringsArray) => strings.join("") }));

import {
  confirmUpdaterRecreate,
  isLikelyUpdaterRecreateDisconnect,
  recreateWaitTimeoutError,
} from "./updater-recreate.js";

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
  const before = "2026-08-27T20:00:00.000Z";
  const after = "2026-08-27T21:00:00.000Z";
  const state = { finishedBefore: before, running: false, supported: true, installKind: "sidecar" };

  it.each([
    ["changed", {}, { ok: true, finishedAt: after }],
    ["failed", {}, { ok: false, finishedAt: after }],
    ["changed", { finishedBefore: null }, { ok: true, finishedAt: after }],
    // The run before this one is no result.
    ["unchanged", {}, { ok: true, finishedAt: before }],
    ["running", { running: true }, { ok: true, finishedAt: before }],
    ["waiting", {}, null],
    // The updater does not answer yet.
    ["waiting", { supported: false, installKind: "compose" }, { ok: true, finishedAt: after }],
  ])("says %s for %j and %j", (verdict, change, lastRun) => {
    expect(confirmUpdaterRecreate({ ...state, ...change, lastRun })).toBe(verdict);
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
    [false, false, "The server did not come back. The updater's log says why."],
  ])("says what to do (server seen: %s, update service seen: %s)", (sawApi, sawSidecar, text) => {
    expect(recreateWaitTimeoutError({ sawApi, sawSidecar }).message).toBe(text);
  });
});
