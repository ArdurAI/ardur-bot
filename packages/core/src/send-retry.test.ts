import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetChangedSend, newClientNonce, sendAttempt } from "./send-retry.js";

const routine = { kind: "routine", id: "tea" };

describe("a new ID", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("is random on a page opened over plain http", () => {
    const { crypto } = globalThis;
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes),
    });
    const ids = Array.from({ length: 100 }, newClientNonce);
    expect(ids.every((id) => /^[0-9a-f]{32}$/.test(id))).toBe(true);
    // A server's short name takes only the first eight characters.
    expect(new Set(ids.map((id) => id.slice(0, 8))).size).toBe(100);
  });
  it("exists without any web crypto", () => {
    vi.stubGlobal("crypto", undefined);
    expect(newClientNonce()).toMatch(/^m-[a-z0-9]+-[a-z0-9]+$/);
  });
});

describe("sending a message again", () => {
  it("keeps the ID of an unchanged message and gives every other message a new one", () => {
    const first = sendAttempt(null, "hello", []);
    expect(sendAttempt(first, "hello", []).nonce).toBe(first.nonce);
    expect(sendAttempt(first, "hello again", []).nonce).not.toBe(first.nonce);
    expect(sendAttempt(null, "hello", []).nonce).not.toBe(first.nonce);
  });
  it("treats a changed draft as a new message, even with the same words", () => {
    const first = sendAttempt(null, "yes", []);
    expect(forgetChangedSend(first, [])).toBeNull();
    expect(forgetChangedSend(null, [routine])).toBeNull();
  });
  it("does not start a routine again when only the text around it changed", () => {
    const first = sendAttempt(null, "make tea", ["tea", "cups"]);
    const changed = forgetChangedSend(first, [routine, { kind: "bot", id: "cups" }]);
    const second = sendAttempt(changed, "make tea now", ["tea", "cups"]);
    expect(second.nonce).not.toBe(first.nonce);
    expect(second.routineNonces).toEqual({ tea: first.nonce, cups: second.nonce });
  });
  it("starts a routine again once it was taken out of the message", () => {
    const first = sendAttempt(null, "make tea", ["tea"]);
    const second = sendAttempt(forgetChangedSend(first, []), "make tea", ["tea"]);
    expect(second.routineNonces.tea).toBe(second.nonce);
    expect(second.nonce).not.toBe(first.nonce);
  });
});
